# Capture a car

Add cars you own to irpaint. A small program photographs each one in iRacing's Paint Shop, and you send us the results. You don't need to install anything or know anything technical.

One car takes about 40 minutes, and you can't use the PC for about half an hour of that. You can queue several and leave it running, for example overnight.

## What you need

- A Windows PC with iRacing
- One or more cars you own that [aren't in irpaint yet](README.md#cars-available)
- Your iRacing customer ID (a number, on your account page). The program usually finds it itself
- A main screen of at least 1920×1080, with Windows **Scale** set to **100%** (Settings → System → Display)
- About 1 GB of free disk space for each car

## Steps

1. Open the newest [capture release](https://github.com/mcowger/iRacingPainter/releases?q=capture-v) and download **`irpaint-capture.exe`** under **Assets**.
2. Start the iRacing UI. Open Paint Shop, make sure **Show Custom Decals** is turned off, and close Paint Shop. Leave the UI on its main page, at its normal zoom.
3. Double-click `irpaint-capture.exe`. Windows may warn you, because the program is not signed: click **More info**, then **Run anyway**.
4. In the black window that opens, check the customer ID it shows and press Enter. If it asks for your ID instead, or shows the wrong one, type yours and press Enter.
5. Type part of your car's name, such as `mustang gt3`, and press Enter. Type the number next to your car and press Enter. It then asks for another car. Add as many as you like, and press Enter on an empty line when that's all.
6. After a 3-second warning, the program takes over the mouse and keyboard, moves the iRacing window, opens Paint Shop and checks that it can see each car. It drops any car you don't own and says so. Don't touch anything until it asks you to press Enter.
7. Before you start, close anything that could pop up over iRacing (chat apps, update prompts, overlays) and make sure the PC won't go to sleep.
8. Press Enter to start. After another 3-second warning, the capture begins. **Now leave the mouse and keyboard alone.**
9. It captures the cars one after another, about half an hour each. Then it says **"Capturing is over, and the mouse and keyboard are yours again."** Leave the black window open: it needs a few more minutes per car to process the pictures.
10. When it says **Done**, you have two files on your Desktop for each car.

Your own paint for each car is set aside while it works, and put back afterwards.

If one car fails, the program carries on with the rest and lists the failed ones at the end, with the reason.

### From a terminal

You can name the cars instead of typing them at the prompt. Repeat `--car` for each one, and add `--yes` to skip the questions:

```
.\irpaint-capture.exe --car "mustang gt3" --car "porsche 911 gt3 r (992)" --yes
```

If you don't own one of the named cars, it stops before capturing anything.

## Send the small files, keep the big ones

| File on your Desktop | Size | What to do |
|---|---|---|
| `irpaint-<car>-processed.zip` | about 20 MB | **Send this to us** |
| `irpaint-<car>.zip` | about 300 MB | **Keep it.** Send it only if we ask |

We ask for the big file if the car doesn't look right. Once we confirm it's fine, you can delete it.

If the program says **"Processing the … failed"**, send that car's big file instead, and tell us the message. The list after **Done** already names it.

The files hold pictures from your Paint Shop, which may show your name and car number.

## If something goes wrong

To stop at any time, press **Ctrl+Alt+Q**. This stops the whole queue. To continue, run the program again with the same cars. It keeps the pictures it already took, but processes finished cars again.

| Problem | What to do |
|---|---|
| "You do not own the …" | Pick a car that Paint Shop lists for you |
| "Not captured; run again to continue" | Fix the reason shown beside each car, using this table, then run the program again with those cars |
| "Paint Shop did not open as expected" | Put the iRacing UI on its main page at its normal zoom, and check that your screen Scale is 100% |
| "the camera did not move" | Something is probably covering Paint Shop. Close it and run the program again |
| "did not show the new paint" | Check that Paint Shop is open with nothing over it, then run the program again |
| "… .bak already exists" | An earlier run was cut off. In `Documents\iRacing\paint\<car>`, rename `car_<your ID>.tga.bak` back to `car_<your ID>.tga`, replacing the file there. Then run the program again |

Still stuck? Send us the message from the black window and `check.png` from `Documents\irpaint-captures`.
