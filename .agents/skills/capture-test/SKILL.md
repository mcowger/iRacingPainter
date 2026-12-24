---
name: capture-test
description: Test irpaint-capture.exe on a real Windows iRacing PC over SSH. Use when asked to try a new capture build, capture a car, or check capture or processing on Windows.
---

# Capture test on a real iRacing PC

Build the Windows program here, copy it to the iRacing PC and run it on the logged-in desktop.
A capture takes up to half an hour and owns the mouse and keyboard. Processing takes a few more minutes.

## Settings

Read `local.md` beside this file (not in git). If it is missing, ask the user, then write it:

```
host: <SSH alias of the iRacing PC, with PowerShell as its shell>
wake: <command that wakes it and waits until it answers, or none>
customer: <iRacing customer ID>
car: <paint folder of the car to test with, one the user owns>
vnc: <MCP server that shows its screen, or none>
```

Paint folders are the values in `viewer/car_paths.json`. A car the user names wins over `car:`.

Below, `HOST`, `CAR` and `ID` are those values. Use `ssh -o LogLevel=ERROR`, and single-quote remote
commands so `$HOME` expands on the PC.

## 1. Check the PC

Wake it, then:

```sh
ssh HOST '(Get-ScheduledTask irpaint-test -ErrorAction SilentlyContinue).State; Get-Process iRacingUI, explorer, LogonUI -ErrorAction SilentlyContinue | Select-Object Name, SessionId; query user'
```

- Task `Running`: a test is already going. Do not start, copy or click anything; go to step 4.
- Needed: the user's session is `Active` on the console and `iRacingUI` is running, on its main page.
- If it is locked (`LogonUI`), logged out or iRacing is closed, look at the screen through `vnc` and ask the user
  before logging in or starting anything.
- The user may be at the PC. If the screen shows them using it, ask first.

Note the installed paint, to compare after the run (it may not exist):

```sh
ssh HOST 'Get-FileHash $HOME\Documents\iRacing\paint\CAR\car_ID.tga* | Format-List Path, Hash'
```

A `car_ID.tga.bak` here is left from an interrupted run and is the user's own paint. The program refuses
to start until it is renamed back; tell the user before touching it.

## 2. Build and deploy

From the repository root:

```sh
(cd viewer && bun run compile:capture)
ssh HOST 'New-Item -Force -ItemType Directory $HOME\irpaint-test | Out-Null'
scp dist/irpaint-capture.exe .agents/skills/capture-test/run.ps1 HOST:irpaint-test/
ssh HOST '& $HOME\irpaint-test\irpaint-capture.exe --self-test'
```

## 3. Preflight, then capture

`--check` selects the car and checks the window layout without touching paint files:

```sh
ssh HOST 'powershell -ExecutionPolicy Bypass -File $HOME\irpaint-test\run.ps1 -Arguments "--car CAR --customer ID --check --yes"'
ssh HOST 'Get-Content $HOME\irpaint-test\log.txt'
```

Wait for the `exit` line (under a minute). Anything but `exit 0`: read the message, and look at
`Documents\irpaint-captures\check.png` (copy it back with `scp`). Then start the capture with the same
command without `--check`.

Never send input over VNC while it runs. Screenshots are fine. A console window on the desktop takes focus, so
do not start other scheduled tasks either. `irpaint-capture.exe --help` lists the other options.

## 4. Watch it

```sh
ssh HOST 'Get-Content $HOME\irpaint-test\log.txt -Tail 4; (Get-ScheduledTask irpaint-test).State'
```

`captured <view> (n of 50)` is the progress. Do not block on it: check every few minutes, and report the count.
If the count does not move between two checks, take a screenshot.

Running the capture again resumes it: views already in `Documents\irpaint-captures\CAR` are kept. For a test
from nothing, ask before removing that folder, or pass `--output` with a new one.

## 5. Verify

The run passed if all of these hold:

- the log ends in `exit 0` and names `irpaint-CAR-processed.zip` (a processing failure also exits 0, with
  `Processing failed:`, so read the message);
- the paint hashes match step 1, and there is no `.bak`;
- both zips import into a scratch folder, leaving the repository's data alone:

```sh
t=$(mktemp -d); mkdir "$t/processed"
desktop=$(ssh HOST '[Environment]::GetFolderPath("Desktop").Replace("\", "/")' | tr -d '\r')
scp "HOST:$desktop/irpaint-CAR.zip" "HOST:$desktop/irpaint-CAR-processed.zip" "$t/"
cp dist/cars.irpack "$t/"; cp captures/cars-full.irpack "$t/processed/"   # the second needs the captures repository
cd viewer
bun run import --data "$t/cars.irpack" --captures "$t/processed" "$t/irpaint-CAR-processed.zip"
bun run import --data "$t/cars.irpack" --captures "$t/raw" "$t/irpaint-CAR.zip"
bun -e 'import {makePaint,encodeTga} from "./src/capture/paints"; await Bun.write(process.argv[1], encodeTga(makePaint("code0")))' "$t/code0.tga"
bun src/cli/main.ts render "$t/code0.tga" --car CAR --data "$t/cars.irpack" --sheet --output "$t/sheet.png"
```

Look at `sheet.png`: stripes should follow the body with no holes or smears. The raw import prints the mesh
quality (all views posed, mean error well under 1 px).

## 6. Finish

Report pass or fail with the counts and mesh numbers. Importing into the real `captures/` and publishing are
separate requests. Remove the scratch folder; leave the zips and the capture folder on the PC.
