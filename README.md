# Favorite Things Draft: Phone Edition

A one-night web app for the gift exchange. Your Mac runs it, and guests on
your Wi-Fi use their phone's browser after scanning a QR code on the TV.

## What you need on the Mac

- Python 3.9 or newer (macOS includes one; `start.sh` checks)
- Home Wi-Fi that guests can join (and internet the first time, to install packages)
- Only for a public link: `cloudflared` (`brew install cloudflared`)

## Start it

```
cd ~/repos/ChristmasGiftExchange
./start.sh
```

The first run takes about a minute because it installs three small Python packages into a
private folder (`.venv`). After that it starts in a few seconds.

When it's ready, Terminal shows a box with:

- **Guest link**: what the QR code points to (also copied to your clipboard)
- **Admin link and PIN**: the admin page opens automatically in your browser; enter the PIN once. It
  also works on your phone.
- **TV link**: what the TV shows; open it from the admin page (see the next section)
- **Backup address**: another address to try on the same Wi-Fi if the guest link doesn't open

If macOS asks whether Python may accept incoming network connections, click **Allow**. Guests'
phones can't connect without it.

Press **Ctrl-C** in Terminal to stop (closing the Terminal window also works, and if anything is
left running, the next `./start.sh` cleans it up by itself). The link stops working right away. Everything entered
so far is saved in `draft.db`, so running `./start.sh` again picks up where you left off. The
link and QR code can change, so close the old TV window and open a new one from the new admin page.

## Put it on the TV

One Mac runs both screens: the admin page on the Mac, and the TV view on the TV over HDMI.

1. Plug in the HDMI cable. In **System Settings > Displays**, set the TV to **Extended display**, not mirrored.
2. On the admin page, click **Open TV screen**. The TV view opens in its own window.
3. Drag that window to the TV and click **Full screen** (or press **F**). Move the mouse if the button is hidden.
4. Run the night from the admin page on the Mac.

To leave full screen, click the TV view and press **Esc** or **F**.

- **The Mac's own screen goes black:** turn on **Displays have separate Spaces** in
  **System Settings > Desktop & Dock**, then log out and back in.
- **The TV cuts off the edges:** turn off overscan in the TV's picture settings (often called
  "Just Scan" or "Screen Fit").

## Test it by yourself

1. Run `./start.sh`. The admin page opens on the Mac. Enter the PIN and click **Open TV screen**.
2. On your phone, join the same Wi-Fi and open the **Admin link** to check that it works there too.
3. Under **Test tools**, tap **Add 5 test guests**.
4. With a second phone (or a private browser tab), scan the QR on the TV and check in a gift as a real guest.
5. On the admin page, tap **Start ranking**. Rank the gifts on the guest phone and submit.
6. Under **Test tools**, tap **Fill test guests' rankings**.
7. Tap **Lock rankings**, then **Run the draft**, then **Next pick** until the reveal is done. Watch the TV and the guest phone.
8. Under **Start over**, tap **Reset the draft** to wipe the test.

## Use a public link instead (guests not on your Wi-Fi)

```
./start.sh --public
```

This opens a free Cloudflare Quick Tunnel, so phones can connect from anywhere, including on cellular.
It needs internet and `cloudflared`, and the link is new each time.

## Making changes

Work on a branch so `main` always holds a version that works.

1. Get the latest `main` and start a branch named after the change:

   ```
   git switch main
   git pull
   git switch -c my-change
   ```

2. Edit the files, then try them with `./start.sh`. After changing a `.py` file or a page in
   `templates/`, press Ctrl-C and start again. For `static/` files, reloading the browser is enough.
3. Run the tests. They use a temporary database, so they never touch your real draft:

   ```
   .venv/bin/python -m pip install -r requirements-dev.txt   # first time only
   .venv/bin/python -m pytest tests
   ```

   (`.venv` is created the first time you run `./start.sh`.)

4. Check what changed, then save it and send it to GitHub:

   ```
   git status
   git diff
   git add -A
   git commit -m "Describe the change"
   git push -u origin my-change
   ```

5. Open a pull request on GitHub and merge it into `main`.

`.gitignore` keeps the draft data (`draft.db`), admin PIN (`.admin_pin`), logs and `.venv` out of git.

## Files

- `app.py`: the web server
- `draft_logic.py`: last year's draft rules, unchanged
- `templates/`, `static/`: the guest, admin and TV pages
- `draft.db`: the night's data (created on first run)
- `tests/`: automated tests for the server
- `requirements.txt`, `requirements-dev.txt`: packages for running the app, and for testing it
- `SPEC.md`: the full design contract
