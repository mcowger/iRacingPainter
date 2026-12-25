# Capture a car

Add a car you own to irpaint. A small program photographs it in iRacing's Paint Shop, and you send us the result. You don't need to install anything or know anything technical.

It takes about 40 minutes, and you can't use the PC for about half an hour of that.

## What you need

- A Windows PC with iRacing
- A car you own that [isn't in irpaint yet](README.md#cars-available)
- Your iRacing customer ID (a number, on your account page). The program usually finds it itself
- A main screen of at least 1920×1080, with Windows **Scale** set to **100%** (Settings → System → Display)
- About 1 GB of free disk space

## Several cars at once

You can queue cars, for example to capture them overnight. After you choose a car, the program asks for another; press Enter on an empty line when that is all. From a terminal, repeat `--car`:

```
.\irpaint-capture.exe --car "mustang gt3" --car "porsche 911 gt3 r" --yes
```

It first checks every car, then captures them one after another, then processes them. A car that fails does not stop the others, and the program lists it at the end. Upload every file it names.

## Steps

1. Download **`irpaint-capture.exe`** from [this link](https://github.com/mcowger/iRacingPainter/releases/download/capture/irpaint-capture.exe).
2. Start the iRacing UI. Open Paint Shop, make sure **Show Custom Decals** is turned off, and close Paint Shop. Leave the UI on its main page, at its normal zoom.
3. Double-click `irpaint-capture.exe`. Windows may warn you, because the program is not signed: click **More info**, then **Run anyway**.
4. In the black window that opens, check the customer ID it shows and press Enter. If it asks for your ID instead, or shows the wrong one, type yours and press Enter.
5. Type part of your car's name, such as `mustang gt3`, and press Enter. Type the number next to your car and press Enter.
6. After a 3-second warning, the program takes over the mouse and keyboard, moves the iRacing window, opens Paint Shop and checks that it can see your car. Don't touch anything until it asks you to press Enter.
7. Before you start, close anything that could pop up over iRacing (chat apps, update prompts, overlays) and make sure the PC won't go to sleep.
8. Press Enter to start. After another 3-second warning, the capture begins. **Now leave the mouse and keyboard alone.**
9. After about half an hour it says **"The capture is done, and the mouse and keyboard are yours again."** Leave the black window open: it needs a few more minutes to process the pictures.
10. When it says **Done**, you have two files on your Desktop.

Your own paint for that car is set aside while it works, and put back afterwards.

## Send the small file, keep the big one

| File on your Desktop | Size | What to do |
|---|---|---|
| `irpaint-<car>-processed.zip` | about 20 MB | **Send this to us** |
| `irpaint-<car>.zip` | about 300 MB | **Keep it.** Send it only if we ask |

We ask for the big file if the car doesn't look right. Once we confirm it's fine, you can delete it.

If the program says **"Processing failed"**, send the big file instead, and tell us the message.

Both files hold pictures from your Paint Shop, which may show your name and car number.

## If something goes wrong

To stop at any time, press **Ctrl+Alt+Q**. To continue, run the program again with the same car: it keeps the pictures it already took.

| Problem | What to do |
|---|---|
| "You do not own the …" | Pick a car that Paint Shop lists for you |
| "Paint Shop did not open as expected" | Put the iRacing UI on its main page at its normal zoom, and check that your screen Scale is 100% |
| "the camera did not move" | Something is probably covering Paint Shop. Close it and run the program again |
| "did not show the new paint" | Check that Paint Shop is open with nothing over it, then run the program again |
| "… .bak already exists" | An earlier run was cut off. In `Documents\iRacing\paint\<car>`, rename `car_<your ID>.tga.bak` back to `car_<your ID>.tga`, replacing the file there. Then run the program again |

Still stuck? Send us the message from the black window and `check.png` from `Documents\irpaint-captures`.
