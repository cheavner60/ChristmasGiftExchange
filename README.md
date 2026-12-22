# Favorite Things Draft: Phone Edition

A one-night web app for the gift exchange. Your Mac runs it, a free Cloudflare Quick Tunnel
gives it a public link, and guests use their phone's browser after scanning a QR code on the TV.

## What you need on the Mac

- `cloudflared` (you installed it with `brew install cloudflared`)
- Python 3.9 or newer (macOS includes one; `start.sh` checks)
- An internet connection

## Start it

```
cd ~/Downloads/favorite-things-draft
bash start.sh
```

(Use whatever folder you unzipped it into.) The first run takes about a minute because it installs three small Python packages into a
private folder (`.venv`). After that it starts in a few seconds.

When it's ready, Terminal shows a box with:

- **Guest link**: what the QR code points to (also copied to your clipboard)
- **TV link**: opens automatically in your browser; put that window on the TV
- **Admin link and PIN**: open it on your phone and enter the PIN once
- **Backup address**: only for guests on your Wi-Fi if the internet drops

If macOS asks whether Python may accept incoming network connections, click **Allow**. That's only
needed for the backup address.

Press **Ctrl-C** in Terminal to stop (closing the Terminal window also works, and if anything is
left running, the next `bash start.sh` cleans it up by itself). The public link stops working right away. Everything entered
so far is saved in `draft.db`, so running `bash start.sh` again picks up where you left off. You'll get
a new link, so reopen the TV link to get a new QR code.

## Test it by yourself

1. Run `bash start.sh`. The TV page opens on the Mac.
2. On your phone, turn Wi-Fi off and open the **Admin link**. Enter the PIN.
3. Under **Test tools**, tap **Add 5 test guests**.
4. With a second phone (or a private browser tab), scan the QR on the TV and check in a gift as a real guest.
5. On the admin page, tap **Start ranking**. Rank the gifts on the guest phone and submit.
6. Under **Test tools**, tap **Fill test guests' rankings**.
7. Tap **Lock rankings**, then **Run the draft**, then **Next pick** until the reveal is done. Watch the TV and the guest phone.
8. Under **Test tools**, tap **Start over** to wipe the test.

## Run it with only your home Wi-Fi (no tunnel)

```
bash start.sh --local
```

Guests must be on your Wi-Fi and use the backup address shown in Terminal.

## Files

- `app.py`: the web server
- `draft_logic.py`: last year's draft rules, unchanged
- `templates/`, `static/`: the guest, admin and TV pages
- `draft.db`: the night's data (created on first run)
- `SPEC.md`: the full design contract
