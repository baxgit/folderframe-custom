# Power buttons for the frame (shut down / restart from the FolderFrame menu)

Adds two menu items, **Restart frame** and **Shut down frame**, when the frame's URL contains `power=1`.
A web page cannot power off the computer it runs on, so the buttons call a small helper on the Pi
(`frame-power.py`) that listens on `127.0.0.1:8099` only. A browser on any other device cannot reach it,
so the buttons do nothing on a phone or laptop. Each button needs a second tap within 5 seconds to confirm.

## Install on the Pi (it has no internet, so copy the files over from your computer)

From the computer that has this repository (use the Pi's address and your username):

    scp custom/pi/frame-power.py custom/pi/frame-power.service <user>@<pi-ip>:/tmp/

Then on the Pi (SSH in, or Ctrl+Alt+T on its desktop):

    sudo mkdir -p /opt/frame-power
    sudo cp /tmp/frame-power.py /opt/frame-power/
    sudo cp /tmp/frame-power.service /etc/systemd/system/
    sudo systemctl daemon-reload
    sudo systemctl enable --now frame-power
    curl http://127.0.0.1:8099/ping            # should print: frame-power ok

(You can also create the two files with `sudo nano` and paste their contents.)

Safe test, no power change: `curl -X POST http://127.0.0.1:8099/shutdown` WOULD shut the Pi down, so to try it
harmlessly run the helper by hand instead: `DRY_RUN=1 FRAME_POWER_PORT=18099 python3 /opt/frame-power/frame-power.py`
and POST to port 18099. It prints what it would have run.

## Turn it on in the frame

Add `&power=1` to the URL in the autostart file (`~/.config/labwc/autostart`), then restart Chromium.
Open the three-dot viewer menu: the two buttons sit above "About". `&powerport=` changes the port.

## Notes

- After a shutdown the Pi stays off until power is applied again (the Pi 5's power button, or unplug and replug).
- Chromium may show a one-time prompt about reaching "devices on your local network" the first time a button is used.
  Allow it. If a button says "Power helper not reachable", check `systemctl status frame-power`.
- The helper runs as root and only ever runs `systemctl poweroff` or `systemctl reboot`. To remove it:
  `sudo systemctl disable --now frame-power && sudo rm /etc/systemd/system/frame-power.service`.
